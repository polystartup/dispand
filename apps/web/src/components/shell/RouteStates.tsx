import { Link, useRouter, type ErrorComponentProps } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Bloom } from "./DispandWordmark.tsx";

const panel = "grid min-h-[50dvh] place-items-center px-5 text-center";

/** A route that threw, while loading or while rendering: a generic text (never the error's own) and a retry that runs the route's loading again. */
export function RouteError({ reset }: ErrorComponentProps) {
  const { t } = useTranslation("common");
  const router = useRouter();
  return (
    <div role="alert" className={panel}>
      <div>
        <p className="text-[17px] font-medium">{t("routeError.title")}</p>
        <p className="mt-1 text-[14px] text-muted">{t("errors.generic")}</p>
        <Button
          type="button"
          variant="outline"
          className="mt-4"
          onClick={() => {
            reset();
            void router.invalidate();
          }}
        >
          {t("routeError.retry")}
        </Button>
      </div>
    </div>
  );
}

/** A route that waits for more than a moment (the router shows it after its default delay). */
export function RoutePending() {
  const { t } = useTranslation("common");
  return (
    <p role="status" className={`${panel} text-[14px] text-muted`}>
      <span className="flex flex-col items-center gap-1">
        <Bloom />
        {t("loading")}
      </span>
    </p>
  );
}

/**
 * What a Read-only person opens: Data, a table, Pages, a page, Your profile and Connected apps, for their access tokens, and
 * the pairing page, which tells them why they can't pair a runner.
 */
export const readerMay = (pathname: string) => /^\/(settings\/(data|pages|connected-apps)|p|profile|pair)(\/|$)/.test(pathname);

/** A link to anything a Read-only person can't open: no crash, and the way back to where they can read. */
export function ReaderCantOpen() {
  const { t } = useTranslation("common");
  return (
    <div className={panel}>
      <div>
        <h1 className="text-[17px] font-medium">{t("cantOpen")}</h1>
        <p className="mt-1 text-[14px] text-muted">{t("readOnlyOpens")}</p>
        <Button asChild variant="outline" className="mt-4">
          <Link to="/settings/data">{t("goToData")}</Link>
        </Button>
      </div>
    </div>
  );
}

export function RouteNotFound() {
  const { t } = useTranslation("common");
  return (
    <div className={panel}>
      <div>
        <p className="text-[17px] font-medium">{t("notFound.title")}</p>
        <Button asChild variant="outline" className="mt-4">
          <Link to="/">{t("notFound.link")}</Link>
        </Button>
      </div>
    </div>
  );
}

/** The router's defaults: every route has them unless it sets its own. */
export const routeStates = { defaultErrorComponent: RouteError, defaultPendingComponent: RoutePending, defaultNotFoundComponent: RouteNotFound };
