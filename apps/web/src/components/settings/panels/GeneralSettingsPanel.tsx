import { SettingsPageContainer } from "../settingsLayout";
import { NotificationsSection } from "./NotificationsSection";
import { SidebarSection } from "./SidebarSection";
import { ConfirmationsSection } from "./ConfirmationsSection";
import { DisplaySection } from "./DisplaySection";

export function GeneralSettingsPanel() {
  return (
    <SettingsPageContainer>
      <NotificationsSection />
      <SidebarSection />
      <ConfirmationsSection />
      <DisplaySection />
    </SettingsPageContainer>
  );
}
