import { oauthProvider } from "@better-auth/oauth-provider";
import { getTableColumns, type Table } from "drizzle-orm";
import { expect, test } from "vitest";
import * as schema from "../db/schema.ts";

// The provider plugin reads and writes its models through Better Auth's Drizzle adapter, by the
// tables `db/schema.ts` exports under the models' names: each of its fields must be a column there,
// as required as the plugin says, and no column may be missing from it.

test("the OAuth provider's tables have exactly its models' fields, as required as it says", () => {
  const models = oauthProvider({ loginPage: "/sign-in", consentPage: "/connect" }).schema;
  expect(Object.keys(models).sort()).toEqual([
    "oauthAccessToken",
    "oauthClient",
    "oauthClientAssertion",
    "oauthClientResource",
    "oauthConsent",
    "oauthRefreshToken",
    "oauthResource",
  ]);
  for (const [key, model] of Object.entries(models)) {
    const name = (model as { modelName?: string }).modelName ?? key;
    const table = (schema as unknown as Record<string, Table>)[name];
    expect(table, name).toBeDefined();
    const columns = getTableColumns(table!);
    const fields = model.fields as Record<string, { required?: boolean; type: string | string[] }>;
    expect(Object.keys(columns).sort(), name).toEqual(["id", ...Object.keys(fields)].sort());
    for (const [field, spec] of Object.entries(fields)) {
      const column = columns[field]!;
      // The plugin's arrays and JSON are stored as PostgreSQL arrays and jsonb (the adapter's `supportsArrays`, `supportsJSON` on pg).
      if (spec.type === "string[]") expect(column.getSQLType(), `${name}.${field}`).toBe("text[]");
      if (spec.type === "json") expect(column.getSQLType(), `${name}.${field}`).toBe("jsonb");
      if (spec.required) expect(column.notNull, `${name}.${field} is required`).toBe(true);
    }
  }
});
