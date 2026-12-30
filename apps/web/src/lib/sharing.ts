import { ORPCError } from "@orpc/client";
import { useMutation, useMutationState, useQuery, useQueryClient, type MutationState } from "@tanstack/react-query";
import { api, orpc } from "./api.ts";
import { invalidatePaths } from "./query-client.ts";
import { refused, untilRefused } from "./run-watch.ts";

type Conversation = NonNullable<Awaited<ReturnType<typeof api.runs.access>>["conversation"]>;
/** What a request asks for, and the version of the sharing its page showed (`runs.share`). */
type Ask = { shared: boolean; version: number };

/** Offline: the request never left, so what was true still is. */
class NotSent extends Error {}
/** An answer that says nothing changed. Any other failure leaves the request possibly done, or still on its way. */
const said = (err: unknown) => err instanceof NotSent || (err instanceof ORPCError && err.status >= 400 && err.status < 500);

/**
 * How the conversation a run is in stands, read again while the page is open, and its person's way to share it or to
 * stop. Their requests are kept with the page's client, so one goes on and its answer counts after the dialog closed.
 *
 * `lost`: one got no answer. Nobody knows then whether it is shared, and no reading tells, as that request may still
 * land: the same one is sent again, with the same version, so only one of the two takes effect, and its answer is the state.
 */
export function useSharing(runId: string | null) {
  const client = useQueryClient();
  const access = orpc.runs.access.queryOptions({ input: { runId: runId ?? "" } });
  const read = useQuery({ ...access, enabled: !!runId, retry: false, refetchInterval: untilRefused });
  const mutationKey = ["conversation-sharing", runId];
  const asked = useMutationState({ filters: { mutationKey, exact: true }, select: (m) => m.state as MutationState<unknown, Error, Ask> });
  const unanswered = asked.slice(asked.findLastIndex((a) => a.status === "success") + 1);
  const lost = unanswered.find((a) => a.status === "error" && !said(a.error))?.variables;
  const last = unanswered.at(-1);
  const pending = last?.status === "pending";
  const conversation: Conversation | null = (!refused(read.error) && read.data?.conversation) || null;
  // Which of the two states the dialog shows: the one before what is on its way, until its answer.
  const going = lost ?? (pending ? last.variables : undefined);
  const shown = going ? !going.shared : !!conversation?.shared;
  const request = useMutation({
    mutationKey,
    // Never after the page came back online by itself, and kept until the page goes: `lost` must not be forgotten.
    networkMode: "always",
    gcTime: Infinity,
    mutationFn: ({ shared, version }: Ask) => {
      if (!lost && !navigator.onLine) throw new NotSent();
      const input = { runId: runId ?? "", version };
      return shared ? api.runs.share(input) : api.runs.unshare(input);
    },
    onSuccess: async (now) => {
      // A read already on its way would bring back the state before.
      await client.cancelQueries({ queryKey: access.queryKey });
      client.setQueryData(access.queryKey, (old) => (old?.conversation ? { ...old, conversation: { ...old.conversation, ...now } } : old));
      void invalidatePaths(client, ["runs", "audit.list"]);
    },
  });
  return {
    /** As last read: null until then, and for a run in no conversation. While `lost`, whether it is shared isn't known. */
    conversation,
    known: !read.isPending,
    answered: !!read.data,
    /** The reader may not read the run, or no longer. */
    refused: refused(read.error),
    shown,
    pending,
    lost: !!lost,
    /** Known to be its person's alone: nothing says so while a request is on its way or `lost`. */
    isPrivate: conversation?.shared === false && !pending && !lost,
    failed: !lost && last?.status === "error" && last.variables?.shared === !shown,
    /** What the server said of the last request, for `refusal` to tell why it was refused. */
    error: last?.error,
    change: () => request.mutate({ shared: !shown, version: lost?.version ?? conversation?.version ?? 0 }),
  };
}
