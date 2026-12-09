import { SettingsPageContainer } from "../settingsLayout";
import { NotificationsSection } from "./NotificationsSection";
import { SidebarSection } from "./SidebarSection";
import { ConfirmationsSection } from "./ConfirmationsSection";
import { DisplaySection } from "./DisplaySection";
import { SidebarNavigationSettings } from "../SidebarNavigationSettings";

export function GeneralSettingsPanel() {
  return (
    <SettingsPageContainer>
      <NotificationsSection />
      <SidebarSection />
      <SidebarNavigationSettings />
      <ConfirmationsSection />
      <DisplaySection />
    </SettingsPageContainer>
  );
}
