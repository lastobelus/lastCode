import { NotificationSettings } from "../NotificationSettings";
import { isElectron } from "../../../env";
import { msg, T, useGT, useMessages } from "gt-react";
import { useScopedSettings, useUpdateScopedSettings } from "../useScopedSettings";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Switch } from "../../ui/switch";
import { SettingsRow, SettingsSection } from "../settingsLayout";
import { useSearchableSetting, useSettingsSubsection } from "../settingsSearch";

const FINISHED_THREAD_ALERT_LABELS = {
  mine: msg("Your threads"),
  all: msg("All threads"),
};

export function NotificationsSection() {
  const subsection = useSettingsSubsection();
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();

  return (
    <SettingsSection {...subsection("notifications")}>
      <NotificationSettings />
      <SettingsRow
        {...setting("notifications-only-when-needed")}
        description={<T>Approvals, questions and failures. Finished turns stay quiet.</T>}
        control={
          <Switch
            checked={settings.notificationsOnlyWhenNeeded}
            disabled={settings.notificationMode === "off"}
            onCheckedChange={(checked) => updateSettings({ notificationsOnlyWhenNeeded: checked })}
            aria-label={gt`Only when a thread needs you`}
          />
        }
      />
      <SettingsRow
        {...setting("in-app-notifications")}
        description={
          <T>
            Show a toast when another thread finishes, fails, or needs input or approval while this
            app has focus.
          </T>
        }
        control={
          <Switch
            checked={settings.inAppNotificationsEnabled}
            onCheckedChange={(checked) => updateSettings({ inAppNotificationsEnabled: checked })}
            aria-label={gt`In-app notifications`}
          />
        }
      />
      {isElectron ? (
        <SettingsRow
          {...setting("host-request-notifications")}
          description={
            <T>
              Show a notification when a machine asks to join. Dismissing or rejecting a request
              silences new notifications for 24 hours.
            </T>
          }
          control={
            <Switch
              checked={settings.hostRequestNotificationsEnabled}
              onCheckedChange={(checked) =>
                updateSettings({ hostRequestNotificationsEnabled: checked })
              }
              aria-label={gt`T3 Connect join requests`}
            />
          }
        />
      ) : null}
      <SettingsRow
        {...setting("finished-thread-alerts")}
        description={
          <T>
            Which threads alert when they finish, fail, or hit a usage limit. Yours are threads you
            started or have sent a message in. Requests for input or approval always alert.
          </T>
        }
        control={
          <Select
            value={settings.finishedThreadAlerts}
            onValueChange={(value) => {
              if (value === "mine" || value === "all") {
                updateSettings({ finishedThreadAlerts: value });
              }
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-full sm:w-40"
              aria-label={gt`Finished thread alerts`}
            >
              <SelectValue>
                {m(FINISHED_THREAD_ALERT_LABELS[settings.finishedThreadAlerts])}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem hideIndicator value="mine">
                {m(FINISHED_THREAD_ALERT_LABELS.mine)}
              </SelectItem>
              <SelectItem hideIndicator value="all">
                {m(FINISHED_THREAD_ALERT_LABELS.all)}
              </SelectItem>
            </SelectPopup>
          </Select>
        }
      />
    </SettingsSection>
  );
}
