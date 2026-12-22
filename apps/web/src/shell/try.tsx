// The shell `npx dispand try` builds the app with (`apps/cli/build.ts`): a note on every page that the
// workspace is a scripted demo. The production build never has it (`none.ts`).
import type { NoticeProps, Shell } from "./contract.ts";

const SELF_HOST = "https://github.com/polystartup/dispand/blob/main/docs/user/self-hosting/install.md";

function Notice({ t }: Readonly<NoticeProps>) {
  return (
    <p role="note" className="mx-1 mb-4 rounded-xl bg-stripe px-3 py-2 text-[13px] leading-snug text-muted">
      <strong className="font-semibold text-fg">{t("try.title")}</strong> {t("try.body")}{" "}
      <a href={SELF_HOST} target="_blank" rel="noreferrer" className="font-medium text-fg underline underline-offset-2">
        {t("try.selfHost")}
      </a>
    </p>
  );
}

export default {
  notice: Notice,
  messages: {
    en: {
      "try.title": "Demo.",
      "try.body": "The business is made up, the agents' replies are scripted, and everything is deleted when you stop npx dispand try.",
      "try.selfHost": "Self-host Dispand",
    },
    fr: {
      "try.title": "Démo.",
      "try.body": "L’entreprise est fictive, les réponses des agents sont scriptées, et tout est supprimé quand vous arrêtez npx dispand try.",
      "try.selfHost": "Héberger Dispand",
    },
  },
} satisfies Shell;
