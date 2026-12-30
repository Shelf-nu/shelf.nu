/**
 * How long a browser may keep what the server sends, checked on the app that
 * `server/index.ts` builds.
 *
 * Requests pass react-router-hono-server's own static file and cache handlers
 * and the app's middleware in the order production runs them. Only the React
 * Router build is a stand-in, so each route's response is known.
 *
 * @see {@link file://./../../server/index.ts} the order under test
 * @see {@link file://./../../server/middleware.ts} noStoreForGeneratedFiles
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Hono } from "hono";
import type { ServerBuild } from "react-router";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { csvResponse } from "~/utils/csv-utf8";

// @vitest-environment node

// why: the build only exists after `react-router build`; these routes answer
// with the headers the real ones set
vi.mock("virtual:react-router/server-build", () => {
  const ics = (headers: Record<string, string> = {}) =>
    new Response("BEGIN:VCALENDAR", {
      headers: { "Content-Type": "text/calendar; charset=utf-8", ...headers },
    });
  const loaders: Record<string, () => Response> = {
    "assets/:assetId/activity.csv": () => csvResponse("note"),
    "bookings/:bookingId/overview/cal.ics": () => ics(),
    "api/get-scanned-barcode/:value": () => Response.json({ barcode: {} }),
    "reports/export/:fileName.csv": () =>
      csvResponse("row", { headers: { "cache-control": "no-cache" } }),
    "api/calendar/feed/:token.ics": () =>
      ics({ "Cache-Control": "private, max-age=300" }),
    ".well-known/assetlinks.json": () =>
      Response.json([], {
        headers: { "Cache-Control": "public, max-age=3600" },
      }),
    "api/user/prefs": () => Response.json({}),
    "bookings/:bookingId/gone.csv": () =>
      new Response("Not found", { status: 404 }),
  };

  return {
    entry: { module: { default: () => new Response("page") } },
    routes: Object.fromEntries(
      Object.entries(loaders).map(([routePath, loader]) => [
        routePath,
        { id: routePath, path: routePath, module: { loader } },
      ])
    ),
    assets: { version: "test", url: "", entry: { module: "", imports: [] } },
    basename: "/",
    publicPath: "/",
    assetsBuildDirectory: "",
    future: {},
    ssr: true,
    isSpaMode: false,
    prerender: [],
    routeDiscovery: { mode: "lazy", manifestPath: "/__manifest" },
  } as unknown as ServerBuild;
});

// why: starts Sentry for the whole process
vi.mock("@server/instrument.server", () => ({}));

// why: protect() checks the session's refresh token in Postgres
vi.mock("~/modules/auth/service.server", () => ({
  validateSession: vi.fn().mockResolvedValue(true),
  refreshAccessToken: vi.fn(),
}));

// why: the workspace switch loads the database client
vi.mock("~/database/db.server", () => ({ db: {} }));

/** Stands in for the build output; holds one client file. */
const buildDirectory = mkdtempSync(path.join(tmpdir(), "shelf-build-"));

let app: Hono;
let cookie: string;

/** Requests a path as a signed-in member. */
const get = (url: string) => app.request(url, { headers: { cookie } }, {});

beforeAll(async () => {
  mkdirSync(path.join(buildDirectory, "client/file-assets"), {
    recursive: true,
  });
  writeFileSync(path.join(buildDirectory, "client/file-assets/app.js"), "");

  // why: the Vite plugin writes these into the server bundle
  vi.stubEnv("REACT_ROUTER_HONO_SERVER_BASENAME", "/");
  vi.stubEnv("REACT_ROUTER_HONO_SERVER_ASSETS_DIR", "file-assets");
  vi.stubEnv("REACT_ROUTER_HONO_SERVER_BUILD_DIRECTORY", buildDirectory);
  // why: any other mode opens a port. The handlers and their order are the same
  vi.stubEnv("NODE_ENV", "development");

  app = (await (await import("@server/index")).default) as unknown as Hono;

  const { authSessionKey, createSessionStorage } = await import(
    "@server/session"
  );
  const storage = createSessionStorage();
  const session = await storage.getSession();
  session.set(authSessionKey, {
    accessToken: "access",
    refreshToken: "refresh",
    userId: "user-1",
    email: "user@example.com",
    expiresIn: 3600,
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  });
  cookie = (await storage.commitSession(session)).split(";")[0];
});

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(buildDirectory, { recursive: true, force: true });
});

describe("cache headers on the assembled server", () => {
  it.each([
    ["an activity export", "/assets/asset-1/activity.csv"],
    ["a booking's calendar file", "/bookings/booking-1/overview/cal.ics"],
    ["a barcode that ends like a file", "/api/get-scanned-barcode/ZZ.42"],
  ])("does not let the browser reuse %s", async (_what, url) => {
    const response = await get(url);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });

  it.each([
    ["/reports/export/overdue.csv", "no-cache"],
    ["/api/calendar/feed/token.ics", "private, max-age=300"],
    ["/.well-known/assetlinks.json", "public, max-age=3600"],
  ])("keeps the header %s sets itself", async (url, cacheControl) => {
    const response = await get(url);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(cacheControl);
  });

  it.each([
    ["/static/favicon.ico", "public, max-age=3600"],
    ["/file-assets/app.js", "public, max-age=31536000"],
  ])("keeps the static file %s cached", async (url, cacheControl) => {
    const response = await get(url);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(cacheControl);
  });

  it.each([
    ["a path that does not look like a file", "/api/user/prefs", 200],
    ["the data of a page", "/api/user/prefs.data", 200],
    ["a file that is not there", "/bookings/booking-1/gone.csv", 404],
  ])("adds nothing to %s", async (_what, url, status) => {
    const response = await get(url);

    expect(response.status).toBe(status);
    expect(response.headers.has("cache-control")).toBe(false);
  });
});
