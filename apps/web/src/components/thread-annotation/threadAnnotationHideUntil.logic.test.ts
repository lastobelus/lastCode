import {
  CommandId,
  MessageId,
  ThreadId,
  type AnnotationHideTrigger,
  type ThreadAnnotation,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  annotationDatePreset,
  annotationEditorEdit,
  annotationRevealReason,
  annotationTriggerEdit,
  annotationTriggerInput,
  annotationTriggerSummary,
  formatAnnotationDateTime,
  storedHideUntilDraft,
} from "./threadAnnotationHideUntil.logic";

const now = Date.parse("2026-11-22T03:00:00.000Z");
const serverVersion = "0.1.11-nightly.20261120.4979.1";
const trigger = {
  id: CommandId.make("original-trigger"),
  hiddenAt: "2026-11-21T20:00:00.000Z",
  kind: "checkpoints",
  count: 2,
  baselineVersion: serverVersion,
  seenBuilds: [],
} as const;
const note: ThreadAnnotation = {
  anchorMessageId: MessageId.make("anchor"),
  body: "Finish the review",
  createdAt: trigger.hiddenAt,
  updatedAt: trigger.hiddenAt,
  resolvedAt: null,
  hideUntil: trigger,
};

function edit(overrides: Partial<Parameters<typeof annotationEditorEdit>[0]>) {
  return annotationEditorEdit({
    body: note.body,
    originalBody: note.body,
    annotation: note,
    draft: storedHideUntilDraft(trigger),
    now,
    serverVersion,
    supportsHideUntil: true,
    ...overrides,
  });
}

describe("annotation trigger input", () => {
  it.each(["0", "-1", "1.5", "1e2", "", "9007199254740992"])(
    "rejects an invalid checkpoint count %j",
    (count) => {
      expect(annotationTriggerInput({ kind: "checkpoints", count }, serverVersion, now)).toBeNull();
    },
  );

  it("requires a checkpoint baseline for a new hide and keeps an existing trigger during a dev run", () => {
    expect(
      annotationTriggerInput({ kind: "checkpoints", count: "1" }, "0.1.11-dev", now),
    ).toBeNull();
    expect(edit({ body: "Updated", serverVersion: "0.1.11-dev" })).toEqual({
      body: "Updated",
      bodyEdited: true,
    });
  });

  it("uses the viewer’s calendar for presets and keeps a single instant when viewed in another zone", () => {
    vi.stubEnv("TZ", "Asia/Tokyo");
    try {
      const tomorrow = annotationDatePreset(now, "tomorrow");
      expect(tomorrow).toEqual({ kind: "date", date: "2026-11-23", time: "09:00" });
      const input = tomorrow && annotationTriggerInput(tomorrow, serverVersion, now);
      expect(input).toEqual({ kind: "date", at: "2026-11-23T00:00:00.000Z" });
      expect(annotationDatePreset(now, "monday")?.date).toBe("2026-11-23");
      expect(annotationDatePreset(now, "week")?.date).toBe("2026-11-29");

      vi.stubEnv("TZ", "America/New_York");
      expect(
        storedHideUntilDraft({ ...trigger, kind: "date", at: "2026-11-23T00:00:00.000Z" }),
      ).toEqual({ kind: "date", date: "2026-11-22", time: "19:00" });
      expect(formatAnnotationDateTime("2026-11-23T00:05:00.000Z", "en-US")).toMatch(
        /Nov 22, 2026.*19:05/u,
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("offers today’s afternoon and evening times only before they arrive", () => {
    vi.stubEnv("TZ", "Asia/Tokyo");
    try {
      const afternoon = { kind: "date", date: "2026-11-22", time: "13:00" };
      const tonight = { kind: "date", date: "2026-11-22", time: "19:00" };
      expect(annotationDatePreset(now, "afternoon")).toEqual(afternoon);
      expect(annotationDatePreset(now, "tonight")).toEqual(tonight);
      const atAfternoon = Date.parse("2026-11-22T04:00:00.000Z");
      expect(annotationDatePreset(atAfternoon, "afternoon")).toBeNull();
      expect(annotationDatePreset(atAfternoon, "tonight")).toEqual(tonight);
      expect(annotationDatePreset(Date.parse("2026-11-22T10:01:00.000Z"), "tonight")).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("schedules an elapsed hour even through a repeated local hour", () => {
    vi.stubEnv("TZ", "America/New_York");
    try {
      const beforeFallback = Date.parse("2026-11-01T05:30:37.000Z");
      const draft = annotationDatePreset(beforeFallback, "hour");
      expect(draft).toMatchObject({ kind: "date", date: "2026-11-01", time: "01:30" });
      expect(draft && annotationTriggerInput(draft, serverVersion, beforeFallback)).toEqual({
        kind: "date",
        at: "2026-11-01T06:30:37.000Z",
      });
      const beforeMidnight = Date.parse("2026-11-22T04:40:00.000Z");
      expect(annotationDatePreset(beforeMidnight, "hour")).toMatchObject({
        kind: "date",
        date: "2026-11-22",
        time: "00:40",
      });
      expect(formatAnnotationDateTime("2026-11-22T05:05:00.000Z", "en-US")).toMatch(/00:05/u);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(["2026-11-20", "2026-11-31", ""])("rejects past and invalid dates (%j)", (date) => {
    expect(
      annotationTriggerInput({ kind: "date", date, time: "09:00" }, serverVersion, now),
    ).toBeNull();
  });

  it("handles validateOnReveal, expired preset timestamps, and incomplete targets", () => {
    expect(
      annotationTriggerInput(
        { kind: "checkpoints", count: "2", validateOnReveal: true },
        serverVersion,
        now,
      ),
    ).toEqual({ kind: "checkpoints", count: 2, validateOnReveal: true });
    expect(
      annotationTriggerInput(
        { kind: "date", date: "2026-11-22", time: "03:00", presetAt: now },
        serverVersion,
        now,
      ),
    ).toBeNull();
    expect(
      annotationTriggerInput({ kind: "thread-archived", threadId: null }, serverVersion, now),
    ).toBeNull();
    expect(
      annotationTriggerInput(
        { kind: "pull-request-merged", pullRequest: null },
        serverVersion,
        now,
      ),
    ).toBeNull();
  });
});

describe("annotation editor edits", () => {
  it("only sends the requested fields for body edit, trigger replacement and Show now", () => {
    expect(edit({ body: "  Changed  " })).toEqual({ body: "Changed", bodyEdited: true });
    const replacement = { kind: "thread-archived", threadId: ThreadId.make("target") } as const;
    expect(edit({ draft: replacement })).toEqual({ hideUntil: replacement });
    expect(edit({ body: "  ", draft: { kind: "none" } })).toEqual({
      body: "",
      bodyEdited: true,
      hideUntil: null,
      expectedHideTriggerId: trigger.id,
    });
    expect(edit({ draft: { kind: "none" } })).toEqual({
      hideUntil: null,
      expectedHideTriggerId: trigger.id,
    });
  });

  it("detects unchanged and modified drafts across trigger kinds", () => {
    const pullRequest = {
      kind: "pull-request-merged",
      host: "github.com",
      repository: "lastobelus/lastCode",
      number: 42,
    } as const;
    const storedPullRequest: AnnotationHideTrigger = {
      id: trigger.id,
      hiddenAt: trigger.hiddenAt,
      ...pullRequest,
    };
    const storedDate: AnnotationHideTrigger = {
      id: trigger.id,
      hiddenAt: trigger.hiddenAt,
      kind: "date",
      at: "2026-11-23T00:00:00.000Z",
    };

    expect(
      annotationTriggerEdit(trigger, { kind: "checkpoints", count: "02" }, serverVersion, now),
    ).toEqual({});
    expect(
      annotationTriggerEdit(
        trigger,
        { kind: "checkpoints", count: "2", validateOnReveal: true },
        serverVersion,
        now,
      ),
    ).toEqual({ hideUntil: { kind: "checkpoints", count: 2, validateOnReveal: true } });
    expect(
      annotationTriggerEdit(
        storedPullRequest,
        { kind: "pull-request-merged", pullRequest },
        serverVersion,
        now,
      ),
    ).toEqual({});
    expect(
      annotationTriggerEdit(
        storedPullRequest,
        { kind: "pull-request-merged", pullRequest: { ...pullRequest, number: 43 } },
        serverVersion,
        now,
      ),
    ).toEqual({ hideUntil: { ...pullRequest, number: 43 } });
    expect(
      annotationTriggerEdit(
        storedPullRequest,
        { kind: "pull-request-merged", pullRequest: null },
        serverVersion,
        now,
      ),
    ).toBeNull();
    expect(
      annotationTriggerEdit(storedDate, storedHideUntilDraft(storedDate), serverVersion, now),
    ).toEqual({});
  });

  it("allows a hide without authored text and keeps legacy writes body-only", () => {
    expect(
      edit({
        annotation: null,
        originalBody: "",
        body: "",
        draft: { kind: "checkpoints", count: "1" },
      }),
    ).toEqual({
      hideUntil: { kind: "checkpoints", count: 1 },
    });
    expect(
      edit({ annotation: null, originalBody: "", body: "", draft: { kind: "none" } }),
    ).toBeUndefined();
    expect(edit({ body: "Changed", supportsHideUntil: false })).toEqual({ body: "Changed" });
  });
});

describe("annotation trigger summaries and reveal reasons", () => {
  const archiveTrigger: AnnotationHideTrigger = {
    id: trigger.id,
    hiddenAt: trigger.hiddenAt,
    kind: "thread-archived",
    threadId: ThreadId.make("archived-target"),
    afterTargetSequence: 1,
  };
  const pullRequestTrigger: AnnotationHideTrigger = {
    id: trigger.id,
    hiddenAt: trigger.hiddenAt,
    kind: "pull-request-merged",
    host: "github.com",
    repository: "lastobelus/lastCode",
    number: 99,
  };
  const dateTrigger: AnnotationHideTrigger = {
    id: trigger.id,
    hiddenAt: trigger.hiddenAt,
    kind: "date",
    at: "2026-11-23T00:00:00.000Z",
  };
  const revealedAt = "2026-11-22T04:00:00.000Z";

  it("formats trigger summaries across trigger kinds", () => {
    expect(annotationTriggerSummary(trigger, undefined, "en")).toBe(
      "until the next 2 checkpoints are installed",
    );
    expect(annotationTriggerSummary(archiveTrigger, undefined, "en")).toBe(
      "until the selected thread is archived",
    );
    expect(annotationTriggerSummary(archiveTrigger, "Live title", "en")).toBe(
      "until Live title is archived",
    );
    expect(annotationTriggerSummary(pullRequestTrigger, undefined, "en")).toBe(
      "until PR #99 is merged",
    );
  });

  it("formats manual reveal reasons across trigger kinds", () => {
    expect(annotationRevealReason({ at: revealedAt, by: "manual", trigger }, undefined, "en")).toBe(
      "Was waiting for the next 2 checkpoints to install",
    );
    expect(
      annotationRevealReason(
        { at: revealedAt, by: "manual", trigger: archiveTrigger },
        undefined,
        "en",
      ),
    ).toBe("Was waiting for the selected thread to be archived");
    expect(
      annotationRevealReason(
        { at: revealedAt, by: "manual", trigger: pullRequestTrigger },
        undefined,
        "en",
      ),
    ).toBe("Was hidden until PR #99 merged");
  });

  it("formats automatic reveal reasons across trigger kinds and outcomes", () => {
    expect(
      annotationRevealReason(
        { at: revealedAt, by: "trigger", trigger, outcome: "installed" },
        undefined,
        "en",
      ),
    ).toBe("2 checkpoints installed");
    expect(
      annotationRevealReason(
        {
          at: revealedAt,
          by: "trigger",
          trigger,
          outcome: "installed",
          installedVersion: serverVersion,
        },
        undefined,
        "en",
      ),
    ).toBe("2 checkpoints installed, now 2026-11-20 • 4979.1");
    expect(
      annotationRevealReason(
        { at: revealedAt, by: "trigger", trigger: archiveTrigger, outcome: "deleted" },
        undefined,
        "en",
      ),
    ).toBe("The selected thread was deleted");
    expect(
      annotationRevealReason(
        { at: revealedAt, by: "trigger", trigger: archiveTrigger, outcome: "archived" },
        "Review notes",
        "en",
      ),
    ).toBe("Review notes was archived");
    expect(
      annotationRevealReason(
        { at: revealedAt, by: "trigger", trigger: pullRequestTrigger, outcome: "closed-unmerged" },
        undefined,
        "en",
      ),
    ).toBe("PR #99 was closed without merging");
    expect(
      annotationRevealReason(
        { at: revealedAt, by: "trigger", trigger: pullRequestTrigger, outcome: "merged" },
        undefined,
        "en",
      ),
    ).toBe("PR #99 was merged");
    expect(
      annotationRevealReason(
        { at: revealedAt, by: "trigger", trigger: dateTrigger, outcome: "due" },
        undefined,
        "en",
      ),
    ).toBe("Scheduled time reached");
  });
});
