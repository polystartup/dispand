import { ORPCError } from "@orpc/client";
import { translated, workspaceHeaders } from "./api.ts";

export type ExportRequest = { workspaceId: string; purpose: "move" | "backup"; passphrase: string };

/**
 * Downloads the encrypted copy whole, then has the browser save it: a file cut short is never saved. The browser keeps what
 * came on its disk, not in the page. A refusal is thrown in the page's language, as the API's are.
 */
export async function downloadExport(request: ExportRequest, signal: AbortSignal): Promise<void> {
  const response = await fetch("/exports", {
    method: "POST",
    headers: { "content-type": "application/json", ...workspaceHeaders() },
    body: JSON.stringify(request),
    signal,
  });
  if (!response.ok) {
    const refused = (await response.json().catch(() => null)) as { code?: string; message?: string; data?: unknown } | null;
    const error = new ORPCError(refused?.code ?? "INTERNAL_SERVER_ERROR", { message: refused?.message, data: refused?.data });
    throw translated(error, document.documentElement.lang === "fr" ? "fr" : "en");
  }
  const name = /filename\*=UTF-8''([^;]+)/.exec(response.headers.get("content-disposition") ?? "")?.[1];
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = name ? decodeURIComponent(name) : "workspace.dispand";
  document.body.append(link);
  link.click();
  link.remove();
  // Once the browser took it: at once, some save an empty file.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
