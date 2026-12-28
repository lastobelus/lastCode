import { useGT } from "gt-react";
import { TelemetrySettings } from "../TelemetrySettings";
import { SettingsPageContainer, SettingsSection } from "../settingsLayout";
import { NotificationsSection } from "./NotificationsSection";
import { SidebarSection } from "./SidebarSection";
import { ConfirmationsSection } from "./ConfirmationsSection";
import { DisplaySection } from "./DisplaySection";
import { SidebarNavigationSettings } from "../SidebarNavigationSettings";

export function GeneralSettingsPanel() {
  const gt = useGT();
  return (
    <SettingsPageContainer>
      <NotificationsSection />
      <SidebarSection />
      <SidebarNavigationSettings />
      <ConfirmationsSection />
      <DisplaySection />
      <SettingsSection id="privacy" title={gt`Privacy & telemetry`}>
        <TelemetrySettings />
      </SettingsSection>
    </SettingsPageContainer>
  );
}
