import { msg, T, useGT, useMessages } from "gt-react";
import { DEFAULT_UNIFIED_SETTINGS, TimestampFormat } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { useScopedSettings, useUpdateScopedSettings } from "../useScopedSettings";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { SettingResetButton, SettingsRow, SettingsSection } from "../settingsLayout";
import { useSearchableSetting, useSettingsSubsection } from "../settingsSearch";
import { nativeLanguageName, SYSTEM_LANGUAGE } from "@t3tools/client-runtime/locales";
import { Switch } from "../../ui/switch";
import { SUPPORTED_LOCALES } from "../../../i18n/locales";

const TIMESTAMP_FORMAT_LABELS = {
  locale: msg("System default"),
  "12-hour": msg("12-hour"),
  "24-hour": msg("24-hour"),
};

const isTimestampFormat = Schema.is(TimestampFormat);

export function DisplaySection() {
  const subsection = useSettingsSubsection();

  return (
    <SettingsSection {...subsection("display")}>
      <UsageLimitsDirectionRow />
      <LanguageRow />
      <TimeFormatRow />
    </SettingsSection>
  );
}

function UsageLimitsDirectionRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      {...setting("usage-limits-show-used")}
      description={
        <T>
          Fill usage limit bars from 0% to 100% used instead of draining the remaining allowance.
        </T>
      }
      resetAction={
        settings.usageLimitsShowUsed !== DEFAULT_UNIFIED_SETTINGS.usageLimitsShowUsed ? (
          <SettingResetButton
            ariaLabel={gt`Reset usage limit bar direction to default`}
            onClick={() =>
              updateSettings({
                usageLimitsShowUsed: DEFAULT_UNIFIED_SETTINGS.usageLimitsShowUsed,
              })
            }
          />
        ) : null
      }
      control={
        <Switch
          checked={settings.usageLimitsShowUsed}
          onCheckedChange={(checked) => updateSettings({ usageLimitsShowUsed: Boolean(checked) })}
          aria-label={gt`Show usage consumed`}
        />
      }
    />
  );
}

function LanguageRow() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const languageValue = SUPPORTED_LOCALES.includes(settings.language)
    ? settings.language
    : SYSTEM_LANGUAGE;
  return (
    <SettingsRow
      {...setting("language")}
      description={<T>System default follows your browser or OS language.</T>}
      resetAction={
        settings.language !== DEFAULT_UNIFIED_SETTINGS.language ? (
          <SettingResetButton
            ariaLabel={gt`Reset language to default`}
            onClick={() =>
              updateSettings({
                language: DEFAULT_UNIFIED_SETTINGS.language,
              })
            }
          />
        ) : null
      }
      control={
        <Select
          value={languageValue}
          onValueChange={(value) => {
            if (value) {
              updateSettings({ language: value });
            }
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-40" aria-label={gt`Language`}>
            <SelectValue>
              {languageValue === SYSTEM_LANGUAGE
                ? m(TIMESTAMP_FORMAT_LABELS.locale)
                : nativeLanguageName(languageValue)}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem hideIndicator value={SYSTEM_LANGUAGE}>
              {m(TIMESTAMP_FORMAT_LABELS.locale)}
            </SelectItem>
            {SUPPORTED_LOCALES.map((locale) => (
              <SelectItem hideIndicator key={locale} value={locale}>
                {nativeLanguageName(locale)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

function TimeFormatRow() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();

  return (
    <SettingsRow
      {...setting("time-format")}
      description={<T>System default follows your browser or OS clock preference.</T>}
      resetAction={
        settings.timestampFormat !== DEFAULT_UNIFIED_SETTINGS.timestampFormat ? (
          <SettingResetButton
            ariaLabel={gt`Reset time format to default`}
            onClick={() =>
              updateSettings({
                timestampFormat: DEFAULT_UNIFIED_SETTINGS.timestampFormat,
              })
            }
          />
        ) : null
      }
      control={
        <Select
          value={settings.timestampFormat}
          onValueChange={(value) => {
            if (isTimestampFormat(value)) {
              updateSettings({ timestampFormat: value });
            }
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-40" aria-label={gt`Timestamp format`}>
            <SelectValue>{m(TIMESTAMP_FORMAT_LABELS[settings.timestampFormat])}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem hideIndicator value="locale">
              {m(TIMESTAMP_FORMAT_LABELS.locale)}
            </SelectItem>
            <SelectItem hideIndicator value="12-hour">
              {m(TIMESTAMP_FORMAT_LABELS["12-hour"])}
            </SelectItem>
            <SelectItem hideIndicator value="24-hour">
              {m(TIMESTAMP_FORMAT_LABELS["24-hour"])}
            </SelectItem>
          </SelectPopup>
        </Select>
      }
    />
  );
}
