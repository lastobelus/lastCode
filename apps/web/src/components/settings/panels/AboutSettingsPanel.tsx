import { PRIVACY_POLICY_URL } from "../../../legalLinks";
import { T, useGT, useMessages } from "gt-react";
import { Link } from "@tanstack/react-router";
import { HOSTED_APP_CHANNEL } from "../../../branding";
import { AboutVersionTitle } from "../AboutVersionTitle";
import { MobileAppSettingsRow } from "../MobileAppSettingsRow";
import { isElectron } from "../../../env";
import { managedTelemetryOffMessage, usePrimaryManagedPolicy } from "../../../state/managedPolicy";
import { usePrimaryEnvironmentId } from "../../../state/environments";
import { Button } from "../../ui/button";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "../settingsLayout";
import { useSearchableSetting, useSettingsSubsection } from "../settingsSearch";
import { AboutVersionSection } from "./AboutVersionSection";

export function AboutSettingsPanel() {
  return (
    <SettingsPageContainer>
      <AppSection />
      <LegalSection />
    </SettingsPageContainer>
  );
}

function AppSection() {
  const subsection = useSettingsSubsection();
  const gt = useGT();
  const setting = useSearchableSetting();
  const primaryPolicy = usePrimaryManagedPolicy();
  // The Welcome page sets up this computer, so it needs one.
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  return (
    <SettingsSection {...subsection("about")}>
      {primaryPolicy ? (
        <SettingsRow
          title={gt`Organization`}
          description={gt`This environment is managed by ${{ organization: primaryPolicy.organization }}. Some settings and features follow its policy.`}
          control={
            primaryPolicy.supportUrl ? (
              <Button
                render={
                  <a href={primaryPolicy.supportUrl} target="_blank" rel="noreferrer noopener" />
                }
                size="sm"
                variant="outline"
              >
                <T>Get help</T>
              </Button>
            ) : null
          }
        />
      ) : null}
      {isElectron || HOSTED_APP_CHANNEL ? (
        <AboutVersionSection />
      ) : (
        <>
          <SettingsRow
            id={setting("app-version").id}
            title={<AboutVersionTitle />}
            description={gt`Current version of the application.`}
          />
        </>
      )}
      <MobileAppSettingsRow />
      {primaryEnvironmentId === null ? null : (
        <SettingsRow
          {...setting("welcome-page")}
          description={gt`See your agents, import projects, and set up your phone.`}
          control={
            // The agents hash opens setup itself, past the first-run sign-in step.
            <Button
              size="sm"
              variant="outline"
              render={<Link to="/welcome" hash={`agents:${primaryEnvironmentId}`} />}
            >
              <T context="verb, opens a page">Open</T>
            </Button>
          }
        />
      )}
    </SettingsSection>
  );
}

function LegalSection() {
  const gt = useGT();
  const messages = useMessages();
  const setting = useSearchableSetting();
  const primaryPolicy = usePrimaryManagedPolicy();
  const telemetryOff = managedTelemetryOffMessage(primaryPolicy, messages);
  return (
    <SettingsSection id="legal" title={gt`Legal`}>
      <SettingsRow
        {...setting("privacy-policy")}
        description={
          telemetryOff === undefined
            ? gt`How we handle your data, including the pseudonymous product usage data T3 Code collects.`
            : gt`How we handle your data. ${{ telemetryOff }}`
        }
        control={
          <Button
            render={<a href={PRIVACY_POLICY_URL} target="_blank" rel="noreferrer noopener" />}
            size="sm"
            variant="outline"
          >
            <T>View policy</T>
          </Button>
        }
      />
      <SettingsRow
        {...setting("open-source-licenses")}
        description={gt`Notices for dependencies, assets, and optional tools used by T3 Code.`}
        control={
          <Button render={<Link to="/settings/open-source-licenses" />} size="sm" variant="outline">
            <T>View licenses</T>
          </Button>
        }
      />
    </SettingsSection>
  );
}
