import { createFileRoute, useBlocker } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { PageHeader } from "../components/Placeholder.tsx";
import { isReader } from "../lib/roles.ts";
import { useWorkspaces } from "../lib/workspace.tsx";
import { NotificationSettings } from "../components/shell/NotificationSettings.tsx";
import { LeaveCodes, ProfileForm } from "../components/shell/ProfileForm.tsx";
import { SignInMethods } from "../components/shell/SignInMethods.tsx";
import { TwoFactorForm } from "../components/shell/TwoFactorForm.tsx";
import { useLinkReturn } from "../lib/link-return.ts";

export const Route = createFileRoute("/_app/profile")({ component: YourProfile });

/** User › Your profile: what agents read about the person, what they hear about and how, how they sign in (password, providers) and two-factor sign-in. */
function YourProfile() {
  const { t } = useTranslation("shell");
  // Back from linking a provider (`/profile?linked=<id>`): the page says what came of it, once.
  const returned = useLinkReturn(Route.useRouteContext().user.email);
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
        <SignInMethods returned={returned} />
        <TwoFactorForm onCodes={setCodesShown} />
      </div>
      <LeaveCodes open={blocker.status === "blocked"} onStay={() => blocker.reset?.()} onLeave={() => blocker.proceed?.()} />
    </>
  );
}
