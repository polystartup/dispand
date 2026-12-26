import { useRouter } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import type { LinkReturn } from "../components/shell/SignInMethods.tsx";

/** What a provider link came back with: `?linked=<id>` when it ended, `?link=<id>&error=<code>` when Better Auth refused it; null for any other address. */
export function linkReturn(searchStr: string, email: string): LinkReturn | null {
  const query = new URLSearchParams(searchStr);
  const linked = query.get("linked");
  const refused = query.get("link");
  const error = query.get("error");
  if (linked) return { provider: linked, email };
  return refused && error ? { provider: refused, error, email } : null;
}

/** The address without what `linkReturn` read, nor the provider's own words (`error_description`), so a reload doesn't open Your profile again. */
export function withoutLinkReturn(path: string, searchStr: string) {
  const query = new URLSearchParams(searchStr);
  for (const key of ["linked", "link", "error", "error_description"]) query.delete(key);
  const rest = query.toString();
  return rest ? `${path}?${rest}` : path;
}

/** What the address came back with from a provider link, read once; the address is then cleaned so a reload says nothing again. */
export function useLinkReturn(email: string) {
  const router = useRouter();
  const [returned] = useState(() => linkReturn(router.state.location.searchStr, email));
  useEffect(() => {
    const { pathname, searchStr } = router.state.location;
    if (returned) router.history.replace(withoutLinkReturn(pathname, searchStr));
  }, [returned, router]);
  return returned ?? undefined;
}
