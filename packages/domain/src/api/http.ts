import { OpenAPIGenerator } from "@orpc/openapi";
import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { z } from "zod";
import type { ApiApp } from "./gate.ts";
import { apiRouter } from "./router.ts";

// The read API over HTTP: `/api/v1`, and its OpenAPI document. A router of its own, apart from the app's (`/api/rpc`).

export type { ApiApp };

const PREFIX = "/api/v1";
const json = (status: number, body: unknown) => Response.json(body, { status });

const handler = new OpenAPIHandler(apiRouter, {
  // The code alone, but for a wrong input, whose message names the field: a refusal never says which check it was.
  customErrorResponseBodyEncoder: ({ code, message }) => ({ error: String(code).toLowerCase(), ...(code === "BAD_REQUEST" ? { message } : {}) }),
});

/** The document, made once from the calls' schemas. Zod writes its own as JSON Schema; a date is sent as ISO 8601 text. */
let document: Promise<unknown> | undefined;
const openApi = () =>
  (document ??= new OpenAPIGenerator({
    schemaConverters: [
      {
        condition: (schema) => schema instanceof z.ZodType,
        convert: (schema, { strategy }) => [
          !(schema as z.ZodType).safeParse(undefined).success,
          z.toJSONSchema(schema as z.ZodType, {
            io: strategy,
            unrepresentable: "any",
            override: ({ zodSchema, jsonSchema }) => {
              if (zodSchema._zod.def.type === "date") Object.assign(jsonSchema, { type: "string", format: "date-time" });
            },
          }) as object,
        ],
      },
    ],
  }).generate(apiRouter, {
    info: {
      title: "Dispand read API",
      version: "preview",
      description: "Reads a workspace with an access token. This API is a preview and may change before 1.0.",
    },
    servers: [{ url: PREFIX }],
    components: { securitySchemes: { accessToken: { type: "http", scheme: "bearer" } } },
    security: [{ accessToken: [] }],
    customErrorResponseBodySchema: { type: "object", properties: { error: { type: "string" }, message: { type: "string" } }, required: ["error"] },
  }));

/** Answers one request to `/api/v1`: the document to anyone, a call to an access token (`gate.ts`). */
export async function handleApi(request: Request, app: ApiApp): Promise<Response> {
  if (request.method === "GET" && new URL(request.url).pathname === `${PREFIX}/openapi.json`) return json(200, await openApi());
  const resHeaders = new Headers({ "cache-control": "no-store" });
  const context = { db: app.db, rateLimits: app.rateLimits, headers: request.headers, resHeaders };
  const response = (await handler.handle(request, { prefix: PREFIX, context })).response ?? json(404, { error: "not_found" });
  for (const [name, value] of resHeaders) response.headers.set(name, value);
  return response;
}
