import type { Message } from "@dispand/domain";
import { api } from "./api.ts";

/** What an encrypted copy starts with, as any age file: anything else is refused before a byte is sent. */
const AGE = "age-encryption.org/v1\n";
export const isEncryptedCopy = async (file: File): Promise<boolean> => (await file.slice(0, AGE.length).text()) === AGE;

const key = (workspaceId: string) => `dispand-load:${workspaceId}`;
/** The same file, as far as the browser says: the server has its first bytes only, encrypted. */
const markOf = ({ name, size, lastModified }: File) => JSON.stringify({ name, size, lastModified });

/** The name of the file whose upload into this workspace began in this browser and wasn't loaded; null for none. */
export function begunUpload(workspaceId: string): string | null {
  try {
    const mark = localStorage.getItem(key(workspaceId));
    return mark && (JSON.parse(mark) as { name: string }).name;
  } catch {
    return null;
  }
}
/** Notes which file goes into the workspace, or that none does any more. */
function note(workspaceId: string, mark: string | null) {
  try {
    if (mark === null) localStorage.removeItem(key(workspaceId));
    else localStorage.setItem(key(workspaceId), mark);
  } catch {
    // Without storage, an upload cut by a reload starts again from its beginning.
  }
}
const isNoted = (workspaceId: string, file: File) => {
  try {
    return localStorage.getItem(key(workspaceId)) === markOf(file);
  } catch {
    return false;
  }
};
export const forgetUpload = (workspaceId: string) => note(workspaceId, null);

/** How often a part is tried again in a row, each a little later than the last. */
const TRIES = 5;
const later = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
  });
/** Whether asking again may work: no answer came, the server failed, or the part was out of place, as when only its answer was lost. */
const passes = (error: unknown) => {
  const { code, data } = (error ?? {}) as { code?: unknown; data?: { key?: unknown } };
  return (
    data?.key === "import.offset" ||
    typeof code !== "string" ||
    ["INTERNAL_SERVER_ERROR", "BAD_GATEWAY", "SERVICE_UNAVAILABLE", "GATEWAY_TIMEOUT"].includes(code)
  );
};

/**
 * Sends the file in parts, from where the server says its upload stopped when this browser began it with the same file, else from
 * its beginning. Gives why the workspace takes none, before anything is sent, or null once all of it arrived.
 */
export async function uploadCopy(
  workspaceId: string,
  file: File,
  signal: AbortSignal,
  onProgress: (sent: number, retrying: boolean) => void,
): Promise<Message | null> {
  const status = () => api.organization.importStatus({ workspaceId }, { signal });
  const { received, part, refused } = await status();
  if (refused) return refused;
  let sent: number | undefined = received;
  if (received > 0 && !(received <= file.size && isNoted(workspaceId, file))) {
    await api.organization.importDiscard({ workspaceId }, { signal });
    sent = 0;
  }
  note(workspaceId, markOf(file));
  for (let tries = 0; sent === undefined || sent < file.size;) {
    try {
      sent ??= (await status()).received;
      onProgress(sent, false);
      if (sent >= file.size) break;
      const next: File = new File([file.slice(sent, sent + part)], "part");
      sent = (await api.organization.importPart({ workspaceId, offset: sent, part: next }, { signal })).received;
      tries = 0;
    } catch (error) {
      if (signal.aborted || !passes(error) || ++tries > TRIES) throw error;
      onProgress(sent ?? 0, true);
      // Where it stopped is the server's to say.
      sent = undefined;
      await later(500 * 2 ** tries, signal);
      signal.throwIfAborted();
    }
  }
  onProgress(file.size, false);
  return null;
}
