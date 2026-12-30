import { expect, test } from "vitest";
import { createMcpConnector } from "./mcp.ts";
import type { OAuthState } from "./oauth-provider.ts";

// How a revocation authenticates a client with a secret: as the revocation endpoint's metadata asks, HTTP Basic otherwise.

const ISSUER = "https://as.example";

/** A sign-in's state at `ISSUER`, whose metadata names `methods` for its revocation endpoint, by a client with a secret. */
const signedIn = (methods?: string[]) =>
  ({
    current: ISSUER,
    issuers: {
      [ISSUER]: { tokens: { access_token: "at", refresh_token: "rt", token_type: "Bearer" }, client: { client_id: "app", client_secret: "s3cret" } },
    },
    discovery: {
      authorizationServerMetadata: {
        issuer: ISSUER,
        revocation_endpoint: `${ISSUER}/revoke`,
        ...(methods ? { revocation_endpoint_auth_methods_supported: methods } : {}),
      },
    },
  }) as unknown as OAuthState;

/** Revokes `state` over a fetch that answers 200, and what it sent: its Authorization header and its form. */
async function revoke(state: OAuthState) {
  const sent: { authorization: string | null; form: Record<string, string> }[] = [];
  const connector = createMcpConnector({
    fetch: async (_input, init) => {
      sent.push({ authorization: new Headers(init?.headers).get("authorization"), form: Object.fromEntries(new URLSearchParams(String(init?.body))) });
      return new Response(null, { status: 200 });
    },
  });
  expect(await connector.revoke!({ url: "https://mcp.example/mcp" }, state)).toBe("revoked");
  return sent[0]!;
}

test("a secret goes by HTTP Basic when the server names no method, or names Basic among others", async () => {
  for (const methods of [undefined, ["client_secret_basic", "client_secret_post"]]) {
    const { authorization, form } = await revoke(signedIn(methods));
    expect(authorization).toBe(`Basic ${Buffer.from("app:s3cret").toString("base64")}`);
    expect(form).toEqual({ token: "rt", token_type_hint: "refresh_token" });
  }
});

test("a server that takes a secret only in the form gets it there, with no Authorization header", async () => {
  const { authorization, form } = await revoke(signedIn(["client_secret_post"]));
  expect(authorization).toBeNull();
  expect(form).toEqual({ token: "rt", token_type_hint: "refresh_token", client_id: "app", client_secret: "s3cret" });
});
