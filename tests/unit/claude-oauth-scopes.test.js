import { describe, expect, it } from "vitest";
import { GET } from "../../src/app/api/oauth/[provider]/[action]/route.js";

describe("Claude OAuth permissions", () => {
  it.each(["default", "scope", "scopes"])("requests only profile and inference (%s)", async (key) => {
    const url = new URL("http://localhost/api/oauth/claude/authorize");
    if (key !== "default") url.searchParams.set(key, "org:create_api_key");
    const params = Promise.resolve({ provider: "claude", action: "authorize" });
    const response = await GET(new Request(url), { params });
    expect(response.status).toBe(200);
    const { authUrl } = await response.json();
    const scopes = new URL(authUrl).searchParams.getAll("scope");
    expect(scopes).toHaveLength(1);
    expect(scopes[0].split(" ").sort()).toEqual(["user:inference", "user:profile"]);
  });
});
