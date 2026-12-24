import { createFileRoute, Link, redirect, useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { z } from "zod";
import { AuthCard } from "../components/auth/AuthCard.tsx";
import { SignInForm } from "../components/auth/SignInForm.tsx";
import { returnPath } from "../lib/return-path.ts";
import { useHydratedMark } from "../lib/hydrated-mark.ts";
import { forgetProviderSignIn } from "../lib/sign-out-channel.ts";

/** The page sign-in came from (`?redirect`, set by the app's guard) when it is one of this app's, else a new conversation: `href` wins over `to`. */
const back = (from: string | undefined) => ({ to: "/" as const, href: returnPath(from) });

export const Route = createFileRoute("/login")({
  validateSearch: z.object({
    redirect: z.string().max(8000).optional().catch(undefined),
    // What a provider sign-in that failed comes back with: its id (ours) and Better Auth's error code.
    provider: z.string().max(100).optional().catch(undefined),
    error: z.string().max(200).optional().catch(undefined),
  }),
  beforeLoad: ({ context, search }) => {
    const { needsSetup, user } = context.auth;
    if (needsSetup) throw redirect({ to: "/setup" });
    if (user) throw redirect(back(search.redirect));
  },
  component: Login,
});

function Login() {
  useHydratedMark();
  const { t } = useTranslation("auth");
  const navigate = useNavigate();
  const { redirect: to, provider, error } = Route.useSearch();
  // Here, a provider sign-in this tab left for didn't end.
  useEffect(forgetProviderSignIn, []);
  // Only where this server makes its own accounts: an embedding server signs people in, and resets them, its own way.
  const { enrollsAccounts, providers } = Route.useRouteContext().auth;
  return (
    <AuthCard title={t("signIn.title")} subtitle={t("signIn.subtitle")}>
      <SignInForm onSuccess={() => navigate(back(to))} providers={providers} returnTo={to} failed={provider && error ? { provider, error } : undefined} />
      {enrollsAccounts && (
        <Link to="/reset-password" className="mt-3 inline-flex min-h-11 items-center text-sm font-medium text-accent hover:underline">
          {t("signIn.forgot")}
        </Link>
      )}
    </AuthCard>
  );
}
