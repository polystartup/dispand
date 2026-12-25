import { createFileRoute, useBlocker } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { PageHeader } from "../components/Placeholder.tsx";
import { isReader } from "../lib/roles.ts";
import { useWorkspaces } from "../lib/workspace.tsx";
import { NotificationSettings } from "../components/shell/NotificationSettings.tsx";
import { PasswordForm } from "../components/shell/PasswordForm.tsx";
import { LeaveCodes, ProfileForm } from "../components/shell/ProfileForm.tsx";
import { TwoFactorForm } from "../components/shell/TwoFactorForm.tsx";

export const Route = createFileRoute("/_app/profile")({ component: YourProfile });

/** User › Your profile: what agents read about the person, what they hear about and how, their password and two-factor sign-in. */
function YourProfile() {
  const { t } = useTranslation("shell");
  // A Read-only person is never asked or told anything, so there is nothing for them to say they know, nor to hear about.
  const reader = isReader(useWorkspaces().current?.role);
  // Leaving loses the backup codes on the page, so it asks first, inside the app and when the tab closes.
  const [codesShown, setCodesShown] = useState(false);
  const blocker = useBlocker({ shouldBlockFn: () => codesShown, enableBeforeUnload: () => codesShown, withResolver: true });
  return (
    <>
      <PageHeader title={t("profile.title")} subtitle={reader ? undefined : t("profile.hint")} />
      <div className="max-w-2xl space-y-10">
        {!reader && <ProfileForm />}
        {!reader && <NotificationSettings />}
        <PasswordForm />
        <TwoFactorForm onCodes={setCodesShown} />
      </div>
      <LeaveCodes open={blocker.status === "blocked"} onStay={() => blocker.reset?.()} onLeave={() => blocker.proceed?.()} />
    </>
  );
}
