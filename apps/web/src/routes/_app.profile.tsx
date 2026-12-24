import { createFileRoute } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { PageHeader } from "../components/Placeholder.tsx";
import { NotificationSettings } from "../components/shell/NotificationSettings.tsx";
import { PasswordForm } from "../components/shell/PasswordForm.tsx";
import { ProfileForm } from "../components/shell/ProfileForm.tsx";
import { TwoFactorForm } from "../components/shell/TwoFactorForm.tsx";

export const Route = createFileRoute("/_app/profile")({ component: YourProfile });

/** User › Your profile: what agents read about the person, what they hear about and how, their password and two-factor sign-in. */
function YourProfile() {
  const { t } = useTranslation("shell");
  return (
    <>
      <PageHeader title={t("profile.title")} subtitle={t("profile.hint")} />
      <div className="max-w-2xl space-y-10">
        <ProfileForm />
        <NotificationSettings />
        <PasswordForm />
        <TwoFactorForm />
      </div>
    </>
  );
}
