import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";
import {
  autoSettleDaysField,
  type AutoSettleDaysField,
  buildRestoreDefaultsPatch,
  commitAutoSettleDaysField,
  editAutoSettleDaysField,
  getChangedRestorableSettingLabels,
  syncAutoSettleDaysField,
} from "./SettingsPanels.logic";

describe("restore defaults", () => {
  it("clears a retained custom search URL and groups font changes under one label", () => {
    const settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      browserCustomSearchUrl: "https://search.example/?q=%s",
      fontFamilyComposer: "monospace",
      fontSizePrompt: 19,
      agentFeedback: { mode: "on-request" as const },
    };

    expect(getChangedRestorableSettingLabels(settings)).toEqual(["Prompt font", "Search engine"]);
    const restored = { ...settings, ...buildRestoreDefaultsPatch() };
    expect(getChangedRestorableSettingLabels(restored)).toEqual([]);
    expect(restored.agentFeedback).toEqual(settings.agentFeedback);
  });
});

describe("auto-settle days field", () => {
  const type = (field: AutoSettleDaysField, ...drafts: string[]) =>
    drafts.reduce(editAutoSettleDaysField, field);

  it("saves only the finished edit, never a value typed on the way", () => {
    const typed = type(autoSettleDaysField(14), "1", "", "3", "30");
    expect(typed.pending).toBeNull();

    const committed = commitAutoSettleDaysField(typed);
    expect(committed.submit).toBe(30);
    expect(commitAutoSettleDaysField(committed.field).submit).toBeNull();

    const confirmed = syncAutoSettleDaysField(committed.field, 30);
    expect(confirmed).toMatchObject({ saved: 30, draft: "30", pending: null });
  });

  it.each(["0", "91"])("restores the saved value for %j", (draft) => {
    const committed = commitAutoSettleDaysField(type(autoSettleDaysField(14), draft));
    expect(committed.submit).toBeNull();
    expect(committed.field.draft).toBe("14");
  });
});
