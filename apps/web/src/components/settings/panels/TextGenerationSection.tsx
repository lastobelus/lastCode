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
import { useSearchableSetting } from "../settingsSearch";
import { AdvancedSettings } from "../AdvancedSettings";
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
  const gt = useGT();
  const setting = useSearchableSetting();

  return (
    <SettingsSection id="text-generation" title={gt`Text generation`}>
      <TextGenerationModelRow />
      <AdvancedSettings
        targetIds={[setting("thread-title-instructions").id, setting("response-streaming").id]}
      >
        <ThreadTitleInstructionsSettings />
        <ResponseStreamingRow />
      </AdvancedSettings>
    </SettingsSection>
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
