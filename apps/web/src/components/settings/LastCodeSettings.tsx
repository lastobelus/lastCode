import { LocalCiSettingsSection } from "./LocalCiSettings";
import { SettingsPageContainer, SettingsSection, SettingsRow } from "./settingsLayout";
import { PaletteIcon, HardDriveIcon } from "lucide-react";
import { LastCodeSidebarSettings } from "./LastCodeSidebarSettings";
import { LastCodeLocalUpdatesSettings } from "./LastCodeLocalUpdatesSettings";
import { LastCodeEnvironmentIconSettings } from "./LastCodeEnvironmentIconSettings";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { LastCodeAnnotationSettings } from "./LastCodeAnnotationSettings";
import { LastCodeThreadTagSettings } from "./LastCodeThreadTagSettings";
import { LastCodeMessageAppearanceSettings } from "./LastCodeMessageAppearanceSettings";
import { LastCodeWorkStatusSettings } from "./LastCodeWorkStatusSettings";
import { LastCodeHandoffSettings } from "./LastCodeHandoffSettings";
import { LastCodeScrollbarSettings } from "./LastCodeScrollbarSettings";
import { LastCodePageScrollSettings } from "./LastCodePageScrollSettings";
import { LastCodeImportSettings } from "./LastCodeImportSettings";
import { LastCodeOwnerActivitySettings } from "./LastCodeOwnerActivitySettings";
import { LastCodeEnvironmentPauseSettings } from "./LastCodeEnvironmentPauseSettings";
import { LastCodePullRequestWatchSettings } from "./LastCodePullRequestWatchSettings";
import { Button } from "../ui/button";

export function LastCodeSettingsPanel() {
  const gt = useGT();
  return (
    <SettingsPageContainer>
      <SettingsSection title={gt`Storage`} icon={<HardDriveIcon className="size-5" />}>
        <SettingsRow
          title={gt`Storage settings`}
          description={gt`Configure worktree suspension, saved workspaces, cleanup and permanent deletion in one place.`}
          control={
            <Button variant="outline" size="sm" render={<Link to="/settings/worktrees" />}>
              <T>Open Storage</T>
            </Button>
          }
        />
      </SettingsSection>
      <LastCodeLocalUpdatesSettings />
      <LastCodeEnvironmentPauseSettings />
      <LastCodeOwnerActivitySettings />
      <LastCodePullRequestWatchSettings />
      <LocalCiSettingsSection />
      <SettingsSection title={gt`Appearance`} icon={<PaletteIcon className="size-5" />}>
        <LastCodeAnnotationSettings />
        <LastCodeThreadTagSettings />
        <LastCodeMessageAppearanceSettings />
        <LastCodeWorkStatusSettings />
        <LastCodeHandoffSettings />
        <LastCodeScrollbarSettings />
        <LastCodeSidebarSettings />
      </SettingsSection>
      <LastCodePageScrollSettings />
      <LastCodeEnvironmentIconSettings />
      <LastCodeImportSettings />
    </SettingsPageContainer>
  );
}
