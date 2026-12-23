import { visibleDeep } from "@dispand/domain/visible-text";
import { useTranslation } from "react-i18next";
import { lineDiff } from "../../lib/line-diff.ts";
import { LineDiff } from "./LineDiff.tsx";

/** A `skills_write` item as the server stored it: the agent's input, and what the person must read beside it (`shown`). */
type Input = { kind: "create" | "change"; name: string; files?: { path: string; text: string }[] };
type Shown = { holders: string[]; steered: boolean; skillMd: string; before?: { files: { path: string; text: string | null }[] } };
/** `kept`: a file that isn't text, which a change giving no other file leaves as it is. */
type File = { path: string; before?: string | null; after?: string; kept?: true };

/** The files before and after, by path inside the skill's folder: SKILL.md first, then the others as the agent gave them or kept. */
function filesOf(input: Input, shown: Shown): File[] {
  const prefix = `${input.name}/`;
  const before = new Map((shown.before?.files ?? []).map((f) => [f.path.startsWith(prefix) ? f.path.slice(prefix.length) : f.path, f.text]));
  const after = new Map<string, string>([["SKILL.md", shown.skillMd]]);
  if (input.files) for (const f of input.files) after.set(f.path, f.text);
  // A change that gives no other file keeps them as they are.
  const kept = new Set(input.files ? [] : [...before.keys()].filter((path) => path !== "SKILL.md"));
  for (const path of kept) if (before.get(path) !== null) after.set(path, before.get(path)!);
  const paths = [...new Set([...after.keys(), ...before.keys()])];
  return paths.map((path) => ({
    path,
    ...(before.has(path) ? { before: before.get(path) } : {}),
    ...(after.has(path) ? { after: after.get(path) } : {}),
    ...(kept.has(path) && before.get(path) === null ? { kept: true as const } : {}),
  }));
}

type State = "added" | "notText" | "removed" | "replaced" | "same" | "changed" | null;
const stateOf = (file: File, change: boolean): State =>
  !change || file.before === undefined
    ? change
      ? "added"
      : null
    : file.kept
      ? "notText"
      : file.after === undefined
        ? "removed"
        : file.before === null
          ? "replaced"
          : file.before === file.after
            ? "same"
            : "changed";

/**
 * The card of a skill an agent wrote: what the person approves is standing instructions, so it shows every file whole,
 * a change as each file before and after, the agents that follow it, and a plain warning when the Job had read outside text.
 */
export function SkillProposal({ input, shown: given }: Readonly<{ input: Input; shown?: Shown }>) {
  const { t } = useTranslation("questions");
  // Decided or made long ago: the input alone, which is still what was saved.
  if (!given) return null;
  const change = input.kind === "change";
  // Files are matched and compared as they came, so two paths that read the same once written out are both shown; then
  // shown with their hidden characters written out (`visibleText`).
  const files = filesOf(input, given).map((file) => {
    const state = stateOf(file, change);
    // Compared as they came too: LineDiff writes the lines out itself.
    return { file: visibleDeep(file), state, diff: state === "changed" ? lineDiff(file.before!, file.after!) : null };
  });
  const shown = visibleDeep(given);
  const name = visibleDeep(input.name);
  return (
    <div className="mt-2 flex flex-col gap-2 text-sm">
      {shown.steered && <p className="font-medium text-danger">{t("proposal.skill.steered")}</p>}
      <p>
        <span className="text-muted">{t("proposal.skill.holders")} </span>
        {shown.holders.length ? shown.holders.join(", ") : t("proposal.skill.noHolder")}
      </p>
      <ul aria-label={t("proposal.skill.files", { skill: name })} className="flex flex-col gap-1">
        {files.map(({ file, state, diff }, i) => (
          <li key={i}>
            <SkillFileChange file={file} state={state} diff={diff} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function SkillFileChange({ file, state, diff }: Readonly<{ file: File; state: State; diff: ReturnType<typeof lineDiff> }>) {
  const { t } = useTranslation("questions");
  // A new skill's files and a change's changed ones start open: nothing the person approves is a click away from being missed.
  const open = state !== "same" && state !== "notText";
  return (
    <details open={open} className="rounded-lg">
      <summary className="cursor-pointer px-1 py-0.5 [overflow-wrap:anywhere]">
        <span className="font-mono">{file.path}</span>
        {state && <span className="ml-2 text-muted">{` ${t(`proposal.skill.state.${state}`)}`}</span>}
      </summary>
      {state === "notText" ? null : state === "removed" ? (
        file.before === null ? null : (
          <pre className="rounded-lg bg-hover p-2 text-[12px] break-words whitespace-pre-wrap line-through">{file.before}</pre>
        )
      ) : diff ? (
        <LineDiff lines={diff} />
      ) : state === "changed" ? (
        // Too long to compare line by line: both whole.
        <div className="flex flex-col gap-1">
          <p className="text-muted">{t("proposal.skill.before")}</p>
          <pre className="rounded-lg bg-hover p-2 text-[12px] break-words whitespace-pre-wrap">{file.before}</pre>
          <p className="text-muted">{t("proposal.skill.after")}</p>
          <pre className="rounded-lg bg-hover p-2 text-[12px] break-words whitespace-pre-wrap">{file.after}</pre>
        </div>
      ) : (
        <pre className="rounded-lg bg-hover p-2 text-[12px] break-words whitespace-pre-wrap">{file.after}</pre>
      )}
    </details>
  );
}
