import { MAX_PART_BYTES, router } from "@dispand/domain";
import { expect, test } from "vitest";
import { capOf, MAX_UPLOAD_BODY_BYTES, UPLOAD_PATHS } from "./body-limits.ts";

type Def = { type: string; shape?: Record<string, Schema>; innerType?: Schema; in?: Schema; out?: Schema; element?: Schema; options?: Schema[] };
type Schema = { _zod: { def: Def } };

/** Whether a schema takes a file anywhere in it. */
function takesFile(schema: Schema | undefined): boolean {
  const def = schema?._zod.def;
  if (!def) return false;
  if (def.type === "file") return true;
  const inner = [...Object.values(def.shape ?? {}), def.innerType, def.in, def.out, def.element, ...(def.options ?? [])];
  return inner.some(takesFile);
}

/** The RPC path of every procedure whose input takes a file. */
function fileProcedures(node: object, path: string[] = []): string[] {
  if ("~orpc" in node) return takesFile((node["~orpc"] as { inputSchema?: Schema }).inputSchema) ? [`/api/rpc/${path.join("/")}`] : [];
  return Object.entries(node).flatMap(([key, child]) => (child && typeof child === "object" ? fileProcedures(child as object, [...path, key]) : []));
}

test("every procedure that takes a file has the upload limit: an ordinary 1 MiB one would refuse its files", () => {
  const taking = fileProcedures(router);
  expect(taking).toContain("/api/rpc/organization/importPart");
  expect(taking.filter((path) => !UPLOAD_PATHS.has(path))).toEqual([]);
});

test("a copy's part of the size the server asks for, with its multipart overhead, fits the limit of its path", () => {
  const part = MAX_PART_BYTES + 64 * 1024;
  expect(part).toBeLessThanOrEqual(MAX_UPLOAD_BODY_BYTES);
  const request = new Request("https://dispand.test/api/rpc/organization/importPart", { method: "POST", headers: { "content-length": String(part) } });
  expect(capOf(request)).toBeGreaterThanOrEqual(part);
});
