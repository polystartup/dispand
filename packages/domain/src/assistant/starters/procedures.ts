import { ORPCError } from "@orpc/server";
import { z } from "zod";
import { message } from "../../messages/index.ts";
import { memberProcedure } from "../../rpc/context.ts";
import { STARTERS } from "./index.ts";

/**
 * The ready-made setups: without an id, each one's id, title, line and needs; with one, all of
 * it, its draft and the questions to ask first included. Reads only: the same for every member.
 */
const get = memberProcedure.input(z.object({ id: z.string().max(64).optional() })).handler(({ input }) => {
  if (input.id === undefined) return { starters: STARTERS.map(({ id, title, line, needs }) => ({ id, title, line, needs })) };
  const starter = STARTERS.find((s) => s.id === input.id);
  if (!starter) throw new ORPCError("NOT_FOUND", message("assistant.starterNotFound"));
  return { starter };
});

export const starters = { get };
