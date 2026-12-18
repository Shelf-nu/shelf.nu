/**
 * The theme preference cookie: what a browser with or without one gets.
 *
 * @see {@link file://./theme.server.ts}
 */
import { describe, expect, it } from "vitest";
import { getThemePreference, serializeThemePreference } from "./theme.server";

// @vitest-environment node

/** A request carrying the given Cookie header, if any. */
function requestWith(cookie?: string) {
  return new Request("http://localhost/", {
    headers: cookie ? { Cookie: cookie } : {},
  });
}

describe("theme preference cookie", () => {
  it("gives Light to a browser that never chose", async () => {
    expect(await getThemePreference(requestWith())).toBe("light");
  });

  it.each(["light", "dark", "auto"] as const)(
    "reads back a saved %s",
    async (preference) => {
      const header = await serializeThemePreference(preference);
      const cookie = header.split(";")[0];
      expect(await getThemePreference(requestWith(cookie))).toBe(preference);
    }
  );

  it("falls back to Light for a value it cannot read", async () => {
    expect(await getThemePreference(requestWith("shelf_theme=garbage"))).toBe(
      "light"
    );
  });

  it("keeps the cookie for a year, site-wide, out of reach of scripts", async () => {
    const header = await serializeThemePreference("dark");
    expect(header).toContain("Path=/");
    expect(header).toContain("Max-Age=31536000");
    expect(header).toContain("HttpOnly");
    expect(header).toContain("SameSite=Lax");
  });
});
