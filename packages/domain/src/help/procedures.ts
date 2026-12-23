import { ORPCError } from "@orpc/server";
import { z } from "zod";
import { GUIDE, type GuidePage, helpLinks } from "../assistant/guide.ts";
import { message } from "../messages/index.ts";
import { memberProcedure, notJob } from "../rpc/context.ts";
import { StorableText } from "../text.ts";

// The Help page: this build's user guide, listed, searched and shown, with no internet needed.

/**
 * The pages that hold every word of `query` (case ignored), in any order: those whose title holds them all first, then
 * their description, then their text, then those where they are spread out.
 */
export function findPages(pages: GuidePage[], query: string): GuidePage[] {
  const words = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const holds = (text: string) => {
    const lower = text.toLocaleLowerCase();
    return words.every((w) => lower.includes(w));
  };
  const rank = (p: GuidePage) => {
    const at = [p.title, p.description, p.text].findIndex(holds);
    return at >= 0 ? at : holds(`${p.title}\n${p.description}\n${p.text}`) ? 3 : -1;
  };
  return pages
    .map((page) => ({ page, at: rank(page) }))
    .filter(({ at }) => at >= 0)
    .sort((a, b) => a.at - b.at)
    .map(({ page }) => page);
}

const entry = ({ path, group, title, description }: GuidePage) => ({ path, group, title, description });

/** The guide's pages in its order, or those that hold `query`. */
const pages = memberProcedure
  .use(notJob)
  .input(z.object({ query: StorableText(120).trim().optional() }))
  .handler(({ input }) => (input.query ? findPages(GUIDE, input.query) : GUIDE).map(entry));

/** One page, its links to other pages turned into Help addresses. */
const page = memberProcedure
  .use(notJob)
  .input(z.object({ path: z.string().max(200) }))
  .handler(({ input }) => {
    const found = GUIDE.find((p) => p.path === input.path);
    if (!found) throw new ORPCError("NOT_FOUND", message("help.pageNotFound"));
    return { ...entry(found), text: helpLinks(found.text, found.path) };
  });

export const help = { pages, page };
