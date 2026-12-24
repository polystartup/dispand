import { useQuery } from "@tanstack/react-query";
import type { ComponentProps } from "react";
import { useTranslation } from "react-i18next";
import { orpc } from "../../lib/api.ts";
import { useHandover } from "../../lib/handover-notice.ts";
import { AuthCard } from "../auth/AuthCard.tsx";
import { useLinkReturn } from "../../lib/link-return.ts";
import { UserMenu } from "./UserMenu.tsx";

/** Focuses what it is put on as it appears. */
const focusOnMount = (element: HTMLElement | null) => element?.focus();

/** What a person sees when they belong to no workspace (their assignments were removed): the owner to ask in each of their organizations. */
export function NoWorkspace({ user }: Pick<ComponentProps<typeof UserMenu>, "user">) {
  const { t } = useTranslation("shell");
  // Back from linking a provider: Your profile opens saying what came of it.
  const returned = useLinkReturn(user.email);
  // Not kept once the screen goes: another account may sign in to this page.
  const contacts = useQuery(orpc.workspace.contacts.queryOptions({ gcTime: 0 }));
  const heir = useHandover();
  return (
    <AuthCard title={t("noWorkspace.title")} subtitle={t("noWorkspace.subtitle")}>
      <div className="space-y-4">
        {/* Focused as it appears, as on the people page where the owner confirmed it. */}
        {heir && (
          <p ref={focusOnMount} tabIndex={-1} role="status" className="text-[14px] text-muted">
            {t("noWorkspace.madeOwner", { name: heir })}
          </p>
        )}
        {contacts.error && (
          <p role="alert" className="text-[14px] text-danger">
            {t("noWorkspace.failed")}
          </p>
        )}
        {contacts.data?.length === 0 && <p className="text-[15px]">{t("noWorkspace.noOrganization")}</p>}
        {contacts.data?.map(({ organizationId, organizationName, owner }) => (
          <p key={organizationId} className="text-[15px] wrap-anywhere">
            <span className="mb-1.5 block text-[13px] font-medium text-muted">{t("noWorkspace.ask", { organization: organizationName })}</span>
            {owner.name}{" "}
            <a className="text-accent underline" href={`mailto:${owner.email}`}>
              {owner.email}
            </a>
          </p>
        ))}
        <UserMenu user={user} workspace={undefined} returned={returned} />
      </div>
    </AuthCard>
  );
}
