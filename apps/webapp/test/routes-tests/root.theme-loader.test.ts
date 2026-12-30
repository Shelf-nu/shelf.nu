/**
 * The root loader hands the theme saved in the `shelf_theme` cookie to the
 * document, and Light when there is none.
 *
 * @see {@link file://../../app/root.tsx}
 * @see {@link file://../../app/utils/theme.server.ts}
 */
import { describe, expect, it, vi } from "vitest";
import { loader } from "~/root";
import { serializeThemePreference } from "~/utils/theme.server";

// why: a browser-like Request drops the Cookie header, so the loader runs in
// Node as it does on the server.
// @vitest-environment node

// why: importing root loads ~/database/db.server, whose module-level connect
// rejects in a DB-less test run; the loader's db read sits behind a session
// this test does not have.
vi.mock("~/database/db.server", () => ({ db: {} }));

/** A request carrying the given Cookie header. */
function requestWithCookie(cookie: string | null) {
  return new Request("http://localhost/", {
    headers: cookie ? { Cookie: cookie } : {},
  });
}

/** Runs the root loader without a session, as on a signed-out page. */
async function loadTheme(cookie: string | null) {
  const result = await loader({
    request: requestWithCookie(cookie),
    context: {
      getSession: () => {
        throw new Error("no session");
      },
    },
    params: {},
  } as unknown as Parameters<typeof loader>[0]);
  const body = (
    result && typeof result === "object" && "data" in result
      ? result.data
      : result
  ) as { theme: unknown };
  return body.theme;
}

describe("root loader theme", () => {
  it("returns the theme saved in the cookie", async () => {
    const cookie = (await serializeThemePreference("dark")).split(";")[0];
    expect(await loadTheme(cookie)).toBe("dark");
  });

  it("returns Light when no theme was saved", async () => {
    expect(await loadTheme(null)).toBe("light");
  });
});
