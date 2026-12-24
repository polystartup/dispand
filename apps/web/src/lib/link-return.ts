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
