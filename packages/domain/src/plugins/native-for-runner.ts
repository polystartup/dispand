import { and, eq } from "drizzle-orm";
import { type Db, inSnapshot } from "../db/client.ts";
import { plugins } from "../db/schema.ts";
import { liveSessionHolding } from "../engine/tooling.ts";
import { meter, recordError, tracer } from "../telemetry/index.ts";
import { pinnedFiles } from "./runner-servers.ts";

const traces = tracer("plugins");
const counts = meter("plugins");

/**
 * `GET /runner/native-plugins/<plugin id>?digest=<digest>`: the plugin's files at that native
 * revision, while a live session on that runner holds it at that revision (`liveSessionHolding`:
 * its agent is granted it, in the plugin's workspace, and it is still the pinned one); null
 * otherwise. Checked at each request: a session ended, a grant removed or a revision moved since
 * the start is a refusal. A community plugin's is never sent, whatever
 * the digest: a session started steered asks for none (`asRun`), so the one asking was started unsteered ("unsteered").
 */
export function nativePluginForRunner(
  db: Db,
  runnerId: string,
  pluginId: string,
  digest: string,
): Promise<{ files: { path: string; base64: string }[] } | "unsteered" | null> {
  return traces.startActiveSpan(
    "runner.native_plugin_files",
    { attributes: { "dispand.runner.id": runnerId, "dispand.plugin.id": pluginId } },
    async (span) => {
      try {
        // Under one snapshot: the mark, the digest and the files are of one moment.
        const { granted, files } = await inSnapshot(db, async (tx) => {
          // A revision that isn't the pinned one is refused before any session is read.
          const [pinned] = await tx
            .select({ community: plugins.community })
            .from(plugins)
            .where(and(eq(plugins.id, pluginId), eq(plugins.nativeDigest, digest)));
          const held = pinned && (await liveSessionHolding(tx, runnerId, (h) => h.nativePlugins.some((p) => p.pluginId === pluginId && p.digest === digest)));
          const granted = held ? pinned : undefined;
          return { granted, files: granted && !granted.community ? await pinnedFiles(tx, pluginId) : [] };
        });
        if (granted?.community) {
          span.setAttribute("dispand.result", "unsteered");
          counts.counter("dispand.runner.plugin_files").add(1, { "dispand.result": "unsteered" });
          return "unsteered";
        }
        if (!granted) {
          span.setAttribute("dispand.result", "not-found");
          counts.counter("dispand.runner.plugin_files").add(1, { "dispand.result": "not-found" });
          return null;
        }
        span.setAttributes({ "dispand.result": "sent", "dispand.files.count": files.length });
        counts.counter("dispand.runner.plugin_files").add(1, { "dispand.result": "sent" });
        return { files: files.map((f) => ({ path: f.path, base64: Buffer.from(f.content).toString("base64") })) };
      } catch (err) {
        recordError(span, "NativePluginFilesFailed");
        throw err;
      } finally {
        span.end();
      }
    },
  );
}
