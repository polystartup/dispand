/**
 * The catalog's mail, calendar and file entries whose sign-in step starts on Private: one person's own account. The person
 * may still pick Shared. Every entry of the catalog's `mail` and `files` groups is here or in `SHARED_BY_DEFAULT`
 * (`catalog.test.ts`).
 */
export const PRIVATE_BY_DEFAULT: readonly string[] = [
  "gmail",
  "microsoft-mail",
  "microsoft-calendar",
  "google-calendar",
  "calendly",
  "google-drive",
  "google-docs",
  "google-sheets",
  "dropbox",
  "box",
];

/** The entries of those groups that start on Shared, each with why. */
export const SHARED_BY_DEFAULT: Readonly<Record<string, string>> = {
  notion: "a team's space, not one person's files",
  airtable: "a team's bases, not one person's files",
  docusign: "a team's signing account",
  imap: "signs in with a password: only a shared account so far",
  "gmail-runner": "runs on a runner, as its machine's account",
  "microsoft-365": "runs on a runner, as its machine's account",
};
