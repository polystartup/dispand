import { visibleDeep } from "@dispand/domain/visible-text";
import { useTranslation } from "react-i18next";
import { useFormat } from "../../lib/format.ts";

/** One branch of a `publish_branch` Approval, as the server staged it (`git/card.ts`). */
type LayerView = {
  repository: string;
  branch: string;
  oldSha: string | null;
  newSha: string;
  summary: {
    commits: { sha: string; subject: string; author: string }[];
    commitCount: number;
    files: { path: string; from?: string; added: number | null; removed: number | null; status: "A" | "M" | "D" | "R" | "T" }[];
    fileCount: number;
    flags: { flag: "ci-config" | "submodule" | "large-file" | "symlink" | "lfs-pointer" | "in-history" | "check"; path: string }[];
    from?: string;
    replaces?: { sha: string; commits: number; onto: string; differs: string[] };
    /** Staged for the repository's default branch. */
    defaultBranch?: true;
  };
  pullRequest: { base: string; title: string; body: string; draft: boolean } | null;
  /** When a runner's check of the Job last passed on exactly this commit; null: not checked for it. */
  checkedAt: string | null;
};

/** A `publish_branch` Approval's push, a stack's, bottom first, or `gone` once one isn't staged any more. */
export type PublishView = LayerView | { stack: LayerView[] } | { gone: true };

const short = (sha: string) => sha.slice(0, 7);

/** A list that scrolls past its height, with its end marked for a group of Approvals to know it was read (`ApprovalGroup`). */
function Scrolled({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div
      role="group"
      // A scrolling box must be reachable by keyboard to be read (axe: scrollable-region-focusable).
      // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={0}
      aria-label={label}
      className="max-h-56 overflow-auto rounded-xl bg-hover p-3 font-mono text-[12.5px] focus-visible:outline-2 focus-visible:outline-accent"
    >
      {children}
      <span aria-hidden data-edge className="-mt-px block h-px" />
    </div>
  );
}

/** What allowing a `publish_branch` call lands: the commits, the files and what to look at twice, then the pull request it opens. */
export function PublishCard({ card: staged }: { card: PublishView }) {
  const { t } = useTranslation("questions");
  // The agent's branch, commits, paths and pull request, shown with their hidden characters written out (`visibleText`).
  const card = visibleDeep(staged);
  if ("gone" in card)
    return (
      <p role="alert" className="rounded-lg bg-hover px-3 py-2 text-[13px] text-danger">
        {t("publish.gone")}
      </p>
    );
  if ("stack" in card)
    return (
      <div className="flex flex-col gap-4">
        <p className="font-medium">{t("publish.stack", { count: card.stack.length, repository: card.stack[0]?.repository })}</p>
        {card.stack.map((layer, i) => (
          <Layer key={layer.branch} card={layer} label={t("publish.layer", { branch: layer.branch })} below={i > 0} />
        ))}
      </div>
    );
  return <Layer card={card} label={t("publish.label")} />;
}

/** One branch the call lands. */
function Layer({ card, label, below = false }: { card: LayerView; label: string; below?: boolean }) {
  const { t } = useTranslation("questions");
  const format = useFormat();
  const { summary, pullRequest: pr } = card;
  return (
    <section aria-label={label} className="flex flex-col gap-3 text-[14px]">
      <p>
        {summary.replaces
          ? t("publish.replaces", {
              count: summary.replaces.commits,
              branch: card.branch,
              repository: card.repository,
              old: short(summary.replaces.sha),
              onto: summary.replaces.onto,
            })
          : card.oldSha
            ? t("publish.onto", { count: summary.commitCount, branch: card.branch, repository: card.repository, from: short(card.oldSha) })
            : t("publish.new", { count: summary.commitCount, branch: card.branch, repository: card.repository })}
      </p>
      {/* Straight onto the default branch, with no pull request to review it first. */}
      {summary.defaultBranch && <p className="font-medium text-danger">{t("publish.defaultBranch", { branch: card.branch })}</p>}
      <p className={card.checkedAt ? "text-success" : "text-muted"}>
        {card.checkedAt ? t("publish.checked", { when: format.dateTimeSeconds(card.checkedAt) }) : t("publish.notChecked")}
      </p>
      {/* By file names only: no line never means the tests are untouched, so nothing is said then. */}
      {summary.flags.some((f) => f.flag === "check") && <p className="font-medium text-danger">{t("publish.checkChanged")}</p>}
      {below && <p className="text-muted">{t("publish.includesBelow")}</p>}
      {summary.replaces && (
        <div role="note" className="rounded-lg bg-hover px-3 py-2 text-[13px]">
          {summary.replaces.differs.length === 0 ? (
            <p>{t("publish.replacesSame", { old: short(summary.replaces.sha), onto: summary.replaces.onto })}</p>
          ) : (
            <>
              <p className="font-medium text-danger">
                {t("publish.replacesDiffer", { count: summary.replaces.differs.length, old: short(summary.replaces.sha), onto: summary.replaces.onto })}
              </p>
              <ul className="mt-1 space-y-0.5 font-mono">
                {summary.replaces.differs.map((path) => (
                  <li key={path} className="break-words">
                    {path}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
      {summary.from && <p className="text-danger">{t("publish.from", { from: summary.from })}</p>}
      {summary.flags.length > 0 && (
        <div role="note" className="rounded-lg bg-hover px-3 py-2 text-[13px]">
          <p className="font-medium text-danger">{t("publish.flagsTitle")}</p>
          <ul className="mt-1 space-y-0.5">
            {summary.flags.map((f) => (
              <li key={`${f.flag} ${f.path}`}>
                {t(`publish.flag.${f.flag}`)}: <code className="font-mono">{f.path}</code>
              </li>
            ))}
          </ul>
        </div>
      )}
      <Scrolled label={t("publish.commits", { count: summary.commitCount })}>
        <ul>
          {summary.commits.map((c) => (
            <li key={c.sha} className="break-words">
              <span className="text-muted">{short(c.sha)}</span> {c.subject} <span className="text-muted">· {c.author}</span>
            </li>
          ))}
        </ul>
        {summary.commitCount > summary.commits.length && (
          <p className="mt-1 text-muted">{t("publish.moreCommits", { count: summary.commitCount - summary.commits.length })}</p>
        )}
      </Scrolled>
      <Scrolled label={t("publish.files", { count: summary.fileCount })}>
        <ul>
          {summary.files.map((f) => (
            <li key={f.path} className="break-words">
              <span className="text-muted" title={t(`publish.status.${f.status}`)}>
                {f.status}
              </span>{" "}
              {f.from ? t("publish.renamed", { from: f.from, path: f.path }) : f.path}{" "}
              <span className="text-muted">{f.added === null ? t("publish.binary") : `+${f.added} −${f.removed}`}</span>
            </li>
          ))}
        </ul>
        {summary.fileCount > summary.files.length && (
          <p className="mt-1 text-muted">{t("publish.moreFiles", { count: summary.fileCount - summary.files.length })}</p>
        )}
      </Scrolled>
      {pr ? (
        <div className="space-y-1">
          <p>{t(pr.draft ? "publish.draftPullRequest" : "publish.pullRequest", { base: pr.base, branch: card.branch })}</p>
          <p className="font-medium break-words">{pr.title}</p>
          {pr.body && (
            <Scrolled label={t("publish.pullRequestBody")}>
              <p className="whitespace-pre-wrap break-words font-sans">{pr.body}</p>
            </Scrolled>
          )}
        </div>
      ) : (
        <p className="text-muted">{t("publish.noPullRequest")}</p>
      )}
    </section>
  );
}
