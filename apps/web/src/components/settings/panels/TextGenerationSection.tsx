import { msg, useGT, useMessages } from "gt-react";
import { DEFAULT_UNIFIED_SETTINGS, type ResponseStreamingMode } from "@t3tools/contracts/settings";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "../useScopedSettings";
import { ThreadTitleInstructionsSettings } from "../ThreadTitleInstructionsSettings";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { SettingResetButton, SettingsRow, SettingsSection } from "../settingsLayout";
import { useSearchableSetting, useSettingsSubsection } from "../settingsSearch";
import { AdvancedSettings } from "../AdvancedSettings";
import { ScopedSwitch } from "../ScopedSwitch";
import { TextGenerationModelRow } from "./TextGenerationModelRow";

const RESPONSE_STREAMING_MODE_LABELS: Record<ResponseStreamingMode, string> = {
  turn: msg("Wait for the full response"),
  paragraph: msg("Show finished paragraphs"),
};

const RESPONSE_STREAMING_MODE_DESCRIPTIONS: Record<ResponseStreamingMode, string> = {
  turn: msg("Text appears once the agent finishes its turn."),
  paragraph: msg("Each paragraph or code block appears as soon as it is complete."),
};

export function TextGenerationSection() {
  const subsection = useSettingsSubsection();
  const setting = useSearchableSetting();

  return (
    <SettingsSection {...subsection("text-generation")}>
      <TextGenerationModelRow />
      <PromptSuggestionsRow />
      <AdvancedSettings
        targetIds={[setting("thread-title-instructions").id, setting("response-streaming").id]}
      >
        <ThreadTitleInstructionsSettings />
        <ResponseStreamingRow />
      </AdvancedSettings>
    </SettingsSection>
  );
}

function PromptSuggestionsRow() {
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["promptSuggestionsEnabled"]);
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...setting("prompt-suggestions")}
      settingKeys={["promptSuggestionsEnabled"]}
      description={gt`Show a predicted next message in the empty composer after a turn, for providers that support it. Tab uses it on web and desktop, Space on mobile. Each is an extra cached request on your plan. Open threads may need a restart to pick up a change.`}
      resetAction={
        mixed ||
        settings.promptSuggestionsEnabled !== DEFAULT_UNIFIED_SETTINGS.promptSuggestionsEnabled ? (
          <SettingResetButton
            ariaLabel={gt`Reset suggest next prompt to default`}
            onClick={() =>
              updateSettings({
                promptSuggestionsEnabled: DEFAULT_UNIFIED_SETTINGS.promptSuggestionsEnabled,
              })
            }
          />
        ) : null
      }
      control={
        <ScopedSwitch
          settingKeys={["promptSuggestionsEnabled"]}
          checked={settings.promptSuggestionsEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ promptSuggestionsEnabled: Boolean(checked) })
          }
          aria-label={gt`Suggest next prompt`}
        />
      }
    />
  );
}

function ResponseStreamingRow() {
  const gt = useGT();
  const messages = useMessages();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixedResponseStreamingMode = useScopedSettingsMixed(["responseStreamingMode"]);
  return (
    <SettingsRow
      serverScoped
      settingKeys={["responseStreamingMode"]}
      {...setting("response-streaming")}
      description={
        mixedResponseStreamingMode
          ? gt`The selected targets use different streaming modes.`
          : messages(RESPONSE_STREAMING_MODE_DESCRIPTIONS[settings.responseStreamingMode])
      }
      resetAction={
        settings.responseStreamingMode !== DEFAULT_UNIFIED_SETTINGS.responseStreamingMode ? (
          <SettingResetButton
            ariaLabel={gt`Reset response streaming to default`}
            onClick={() =>
              updateSettings({
                responseStreamingMode: DEFAULT_UNIFIED_SETTINGS.responseStreamingMode,
              })
            }
          />
        ) : null
      }
      control={
        <Select
          value={mixedResponseStreamingMode ? null : settings.responseStreamingMode}
          onValueChange={(value) => {
            if (value === "turn" || value === "paragraph") {
              updateSettings({ responseStreamingMode: value });
            }
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-56" aria-label={gt`Response streaming`}>
            <SelectValue>
              {(value: ResponseStreamingMode | null) =>
                value === null ? gt`Mixed` : messages(RESPONSE_STREAMING_MODE_LABELS[value])
              }
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem hideIndicator value="turn">
              {messages(RESPONSE_STREAMING_MODE_LABELS.turn)}
            </SelectItem>
            <SelectItem hideIndicator value="paragraph">
              {messages(RESPONSE_STREAMING_MODE_LABELS.paragraph)}
            </SelectItem>
          </SelectPopup>
        </Select>
      }
    />
  );
}
