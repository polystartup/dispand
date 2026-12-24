import { expect, test } from "vitest";
import { linkReturn, withoutLinkReturn } from "./link-return.ts";

test("a link's return is read from the address, whichever way it ended", () => {
  expect(linkReturn("?linked=google", "ada@example.com")).toEqual({ provider: "google", email: "ada@example.com" });
  expect(linkReturn("?link=oidc&error=email_does_not_match", "ada@example.com")).toEqual({
    provider: "oidc",
    error: "email_does_not_match",
    email: "ada@example.com",
  });
  expect(linkReturn("?w=abc", "ada@example.com")).toBeNull();
  expect(linkReturn("?link=oidc", "ada@example.com")).toBeNull();
});

test("what was read is taken from the address and the rest stays", () => {
  expect(withoutLinkReturn("/", "?link=oidc&error=access_denied&w=abc")).toBe("/?w=abc");
  expect(withoutLinkReturn("/", "?link=oidc&error=access_denied&error_description=The+person+refused&w=abc")).toBe("/?w=abc");
  expect(withoutLinkReturn("/", "?linked=google")).toBe("/");
});
